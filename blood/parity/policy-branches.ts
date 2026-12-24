/**
 * Finds the parts of the TypeScript controller that the cases of `policies.ts` never reach.
 * `policies.ts --part=branches` bundles this file and runs it in Node, whose engine counts blocks:
 * the sides of conditions, and what stands behind `&&`, `||` and `??`.
 *
 *     node policy-branches.js <file with requests, one JSON list a line> <address of a fake service>
 */
import { readFileSync } from "node:fs";
import { Session } from "node:inspector/promises";
import { askTypeScript, CASES } from "./jev-cases.js";
import { original } from "./policy-originals.js";

interface Range {
  startOffset: number;
  endOffset: number;
  count: number;
}

const session = new Session();
session.connect();
await session.post("Profiler.enable");
await session.post("Profiler.startPreciseCoverage", {
  callCount: true,
  detailed: true,
});
// Together the requests are longer than a string may be.
const asks = readFileSync(process.argv[2]!);
for (let from = 0; from < asks.length;) {
  const to = asks.indexOf("\n", from);
  const line = asks.toString("utf8", from, to);
  from = to + 1;
  const [op, args] = JSON.parse(line) as [string, string[]];
  await original(op, args);
}
await askTypeScript(process.argv[3]!, "sk-parity-not-a-real-key", CASES);
const { result } = await session.post("Profiler.takePreciseCoverage");
const own = process.argv[1]!;
const text = readFileSync(own, "utf8");
const script = result.find((r) => r.url.endsWith(own))!;

/** The bundler writes the name of each source before its text. */
const files = [...text.matchAll(/^\/\/ (\S+\.[cm]?[jt]s)$/gm)].map((m) => ({
  name: m[1]!,
  from: m.index,
}));
const fileAt = (at: number) => files.findLast((f) => f.from <= at)?.name ?? "";

const missed: { file: string; from: number; to: number }[] = [];
const sizes = new Map<string, { functions: number; reached: number }>();
for (const f of script.functions) {
  const [whole, ...blocks] = f.ranges as [Range, ...Range[]];
  const file = fileAt(whole.startOffset);
  if (!f.functionName && whole.startOffset === 0) continue;
  const row = sizes.get(file) ?? { functions: 0, reached: 0 };
  sizes.set(file, row);
  row.functions++;
  if (whole.count) row.reached++;
  for (const r of whole.count ? blocks : [whole])
    if (r.count === 0)
      missed.push({ file, from: r.startOffset, to: r.endOffset });
}
// A block inside of one that was not reached says nothing new.
const outer = missed.filter(
  (m) => !missed.some((o) => o !== m && o.from <= m.from && m.to <= o.to)
);
console.log(
  JSON.stringify({
    files: Object.fromEntries(sizes),
    missed: outer.map(({ file, from, to }) => ({
      file,
      before: text.slice(Math.max(0, from - 70), from).replace(/\s+/g, " "),
      text: text.slice(from, to).replace(/\s+/g, " ").trim(),
    })),
  })
);
