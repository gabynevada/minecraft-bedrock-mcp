/**
 * Writes down what the tests of the TypeScript controller ask of its policies, so that `policies.ts`
 * can ask the same of both languages:
 *
 *     POLICY_RECORD=file bun test --preload ./parity/record-policies.ts tests/protect.test.ts
 */
import "./steady.js";
import { mock } from "bun:test";
import { appendFileSync } from "node:fs";
import { join } from "node:path";

const CONTROLLER = join(import.meta.dir, "../../src/controller");
const file = process.env["POLICY_RECORD"]!;
const seen = new Set<string>();

function record(op: string, ...args: unknown[]): void {
  const texts = args.map((a) =>
    typeof a === "string" ? a : a === undefined ? "" : JSON.stringify(a)
  );
  // The clock moves on between tests that ask the same.
  const line = JSON.stringify([op, texts]);
  if (seen.has(line)) return;
  seen.add(line);
  appendFileSync(file, `${line}\n`);
}

type Any = (...args: unknown[]) => unknown;
async function wrap(
  module: string,
  wrappers: Record<string, (args: unknown[]) => void>
): Promise<void> {
  const path = join(CONTROLLER, `${module}.ts`);
  const original = { ...((await import(path)) as Record<string, unknown>) };
  void mock.module(path, () => ({
    ...original,
    ...Object.fromEntries(
      Object.entries(wrappers).map(([name, note]) => [
        name,
        (...args: unknown[]) => {
          note(args);
          return (original[name] as Any)(...args);
        },
      ])
    ),
  }));
}

await wrap("protect-policy", {
  protectPlan: ([goal, view, followup]) =>
    record(
      "C",
      goal,
      view,
      String(Date.now()),
      { index: 0, searched: {} },
      [],
      "",
      followup
    ),
});
await wrap("hunt-policy", {
  huntPlan: ([goal, view, memory]) =>
    record("C", goal, view, String(Date.now()), memory, [], "", ""),
});
await wrap("behavior", {
  planBehavior: ([goal, view, progress, behavior, state]) =>
    record("M", goal, view, progress, behavior, state, {
      action: {
        action_id: "x",
        action: "",
        state: "completed",
        reason: null,
        elapsed_ticks: 0,
        evidence: {},
      },
    }),
});
await wrap("policy", {
  candidates: ([goal, view, progress]) =>
    record(
      "M",
      goal,
      view,
      progress,
      { allow_block_breaking: true },
      {
        retreating: false,
        retreat: { harvested: false, failures: 0, searches: 0 },
      },
      {
        action: {
          action_id: "x",
          action: "",
          state: "failed",
          reason: null,
          elapsed_ticks: 0,
          evidence: {},
        },
      }
    ),
});
await wrap("decision-budget", {
  decisionPayload: ([model, state, questions]) =>
    record("P", model as string, state, questions),
});
await wrap("observation-policy", {
  quietEscortObservation: ([view, registration]) =>
    record("R", view, registration as string, String(Date.now()), [], "", {
      type: "protect",
      player: "Ward",
    }),
});
