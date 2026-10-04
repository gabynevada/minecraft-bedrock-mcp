import { expect, test } from "bun:test";
import { FairTickBudget } from "../behavior-pack/src/agent-work-budget.js";

test("native budget bounds work and fairly serves fixed-order callers", () => {
  const budget = new FairTickBudget(2);
  const agents = Array.from({ length: 16 }, () => ({}));
  const served = new Map<object, number>();
  for (let tick = 0; tick < 16; tick++) {
    let work = 0;
    for (const agent of agents)
      if (budget.take(agent, tick)) {
        work++;
        served.set(agent, (served.get(agent) ?? 0) + 1);
      }
    expect(work).toBe(2);
  }
  expect(served.size).toBe(16);
  expect([...served.values()]).toEqual(Array(16).fill(2));
});

test("cancelled and missing native callers release their queue position", () => {
  const budget = new FairTickBudget(1);
  const [a, b, c] = [{}, {}, {}];
  expect(budget.take(a!, 0)).toBe(true);
  expect(budget.take(b!, 0)).toBe(false);
  expect(budget.take(c!, 0)).toBe(false);
  budget.cancel(b!);
  expect(budget.take(c!, 1)).toBe(true);
  expect(budget.take(b!, 1)).toBe(false);
  expect(budget.take(c!, 2)).toBe(false);
  expect(budget.take(c!, 3)).toBe(false);
  expect(budget.take(c!, 4)).toBe(true);
});
