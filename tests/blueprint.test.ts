import { expandPattern } from "../src/jobs/schema.js";
import { expect, test } from "bun:test";
import { buildCell, type Builder } from "../behavior-pack/src/agent-build.js";
import type { AgentAction, AgentInput, Point } from "../src/agent/protocol.js";
import { gameplayJobSchema, jobSchema } from "../src/jobs/schema.js";
import type { OperationResult } from "../src/jobs/protocol.js";

const target = { x: 1, y: 64, z: 1 };
const cell = { position: target, block: "stone" };
test("both roles accept physical blueprints and reject embedded commands and mixed identities", () => {
  const key = { generation: "world", job_id: "1800000000000_abcdefgh" };
  for (const schema of [jobSchema, gameplayJobSchema]) {
    const input = { ...key, action: "blueprint", agent: "Pip", blocks: [cell] };
    expect(schema.safeParse(input).success).toBe(true);
    for (const extra of [
      { agent_id: "other" },
      { blocks: [] },
      { blocks: Array(513).fill(cell) },
      { blocks: [{ ...cell, command: "time set day" }] },
      { blocks: [{ ...cell, block: "stone []" }] },
    ])
      expect(schema.safeParse({ ...input, ...extra }).success).toBe(false);
    expect(
      schema.safeParse({
        ...key,
        action: "append",
        sequence: 0,
        operations: [{ ...cell, type: "build" }],
      }).success
    ).toBe(true);
  }
});

function scenario(reasons: string[], initial = "minecraft:air") {
  let tick = 0;
  const p = {
    location: { x: 0.5, y: 64, z: 1.5 },
    getHeadLocation: () => ({ ...p.location, y: 65.52 }),
    dimension: {
      getBlockFromRay: () => undefined,
      getBlock: (q: Point) => ({
        isValid: true,
        isSolid: q.y === 63,
        isAir: q.y >= 64,
        typeId: q.y === 63 ? "minecraft:dirt" : initial,
      }),
    },
    getComponent: () => ({
      container: {
        size: 36,
        getItem: (i: number) =>
          i === slot ? { typeId: "minecraft:stone" } : undefined,
      },
    }),
    selectedSlotIndex: 0,
  };
  let slot = 12;
  const calls: AgentInput[] = [];
  const cancellations: string[] = [];
  const host: Builder = {
    player: () => p as unknown as ReturnType<Builder["player"]>,
    tick: () => tick,
    run(input) {
      calls.push(input);
      let reason: string | null = null;
      if (input.action === "navigate") p.location = input.position!;
      if (input.action === "equip") slot = input.hotbar_slot!;
      if (input.action === "place") {
        reason = reasons.shift() ?? null;
        if (!reason) initial = "minecraft:stone";
      }
      return {
        action_id: "step",
        action: input.action,
        state: reason === "busy" ? "running" : reason ? "failed" : "completed",
        reason,
        evidence: {},
        elapsed_ticks: 0,
      } satisfies AgentAction;
    },
    cancel: (id) => {
      cancellations.push(id);
    },
  };
  const op = buildCell(cell, host);
  return {
    op,
    calls,
    cancellations,
    finish() {
      let result: OperationResult | undefined;
      for (; tick < 80 && !result; tick++) result = op.poll();
      return result;
    },
  };
}

test("placement retries re-read the target, swap once and navigate to a different stance", () => {
  const f = scenario(["FACE_NOT_VISIBLE", "PLACE_REJECTED"]);
  expect(f.finish()).toMatchObject({
    success: true,
    build: { placed: 1, attempts: 3, retries: 2, moves: 1, swaps: 1 },
  });
  expect(f.calls.filter((a) => a.action === "place")).toEqual(
    Array(3).fill({
      action: "place",
      position: { x: 1, y: 63, z: 1 },
      face: "Up",
      slot: 0,
    })
  );
});
test("no writes on matching or occupied cells; unknown outcomes are never retried", () => {
  for (const [block, message] of [
    ["minecraft:stone", "ALREADY_PRESENT"],
    ["minecraft:dirt", "TARGET_OCCUPIED"],
  ] as const) {
    const f = scenario([], block);
    expect(f.finish()?.message).toBe(message);
    expect(f.calls).toEqual([]);
  }
  const f = scenario(["TIMEOUT"]);
  expect(f.finish()).toMatchObject({
    success: false,
    message: "PLACEMENT_UNCONFIRMED",
    build: { attempts: 1 },
  });
});
test("failed placement is bounded and cancellation interrupts a pending step", () => {
  const f = scenario(Array(20).fill("FACE_NOT_VISIBLE"));
  expect(f.finish()).toMatchObject({
    success: false,
    build: { attempts: 5, retries: 4 },
  });
  const g = scenario(["busy"]);
  g.op.poll();
  g.op.poll();
  expect(g.op.cancel()).toMatchObject({ success: false, message: "CANCELLED" });
  expect(g.cancellations).toEqual(["step"]);
});

test("pattern rows skip holes, alternate walking direction and reject unknown colors", () => {
  const input = {
    origin: { x: -2, y: 64, z: -1 },
    rows: ["a.b", "baa"],
    palette: { a: "stone", b: "sand" },
  };
  expect(
    expandPattern(input).map((c) => [c.position.x, c.position.z, c.block])
  ).toEqual([
    [-2, -1, "stone"],
    [0, -1, "sand"],
    [0, 0, "stone"],
    [-1, 0, "stone"],
    [-2, 0, "sand"],
  ]);
  expect(() => expandPattern({ ...input, rows: ["ac"] })).toThrow(
    "MISSING_PALETTE_ENTRY"
  );
});
