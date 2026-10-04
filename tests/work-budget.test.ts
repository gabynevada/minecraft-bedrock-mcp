import { expect, test } from "bun:test";
import { WorkBudget } from "../behavior-pack/src/work-budget.js";

function fixture() {
  let tick = 0,
    now = 100,
    yields = 0;
  const budget = new WorkBudget(
    () => tick,
    () => now,
    async () => {
      tick++;
      now += 50;
      yields++;
    },
    { tickBudgetMs: 8, stepsPerTick: 4 }
  );
  return {
    budget,
    advance: (ms: number) => {
      now += ms;
    },
    tick: () => {
      tick++;
    },
    yields: () => yields,
  };
}

test("pack work yields after the elapsed budget before starting another unit", async () => {
  const f = fixture();
  expect(f.budget.checkpoint()).toBeUndefined();
  f.advance(8);
  const pause = f.budget.checkpoint();
  expect(pause).toBeInstanceOf(Promise);
  await pause;
  expect(f.yields()).toBe(1);
  expect(f.budget.checkpoint()).toBeUndefined();
});

test("work-unit cap bounds work even with a coarse or stationary clock", async () => {
  const f = fixture();
  for (let i = 0; i < 4; i++) expect(f.budget.checkpoint()).toBeUndefined();
  await f.budget.checkpoint();
  expect(f.yields()).toBe(1);
  for (let i = 0; i < 3; i++) expect(f.budget.checkpoint()).toBeUndefined();
  await f.budget.checkpoint();
  expect(f.yields()).toBe(2);
});

test("natural tick changes renew the allowance without an extra yield", () => {
  const f = fixture();
  expect(f.budget.checkpoint()).toBeUndefined();
  f.advance(50);
  f.tick();
  expect(f.budget.checkpoint()).toBeUndefined();
  expect(f.yields()).toBe(0);
});

test("one indivisible slow call forces a yield before subsequent work", async () => {
  const f = fixture();
  expect(f.budget.checkpoint()).toBeUndefined();
  f.advance(100);
  await f.budget.checkpoint();
  expect(f.yields()).toBe(1);
});
