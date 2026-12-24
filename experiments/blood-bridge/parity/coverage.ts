/**
 * Finds the parts of a bundled script that never run. This has to happen in Node, whose engine counts
 * blocks: the sides of conditions, and what stands behind `&&`, `||` and `??`.
 */
import { readFileSync } from "node:fs";
import { Session } from "node:inspector/promises";

interface Range {
  startOffset: number;
  endOffset: number;
  count: number;
}
export interface Coverage {
  files: Record<string, { functions: number; reached: number }>;
  missed: { file: string; before: string; text: string }[];
}

/** Runs something and says what of the running script it did not reach. */
export async function measure(work: () => Promise<void>): Promise<Coverage> {
  const session = new Session();
  session.connect();
  await session.post("Profiler.enable");
  await session.post("Profiler.startPreciseCoverage", {
    callCount: true,
    detailed: true,
  });
  await work();
  const { result } = await session.post("Profiler.takePreciseCoverage");
  const own = process.argv[1]!;
  const text = readFileSync(own, "utf8");
  const script = result.find((r) => r.url.endsWith(own))!;
  // The bundler writes the name of each source before its text.
  const sources = [...text.matchAll(/^\/\/ (\S+\.[cm]?[jt]s)$/gm)].map((m) => ({
    name: m[1]!,
    from: m.index,
  }));
  const files: Coverage["files"] = {};
  const missed: { file: string; from: number; to: number }[] = [];
  for (const f of script.functions) {
    const [whole, ...blocks] = f.ranges as [Range, ...Range[]];
    if (!f.functionName && whole.startOffset === 0) continue;
    const file =
      sources.findLast((s) => s.from <= whole.startOffset)?.name ?? "";
    const row = (files[file] ??= { functions: 0, reached: 0 });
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
  return {
    files,
    missed: outer.map(({ file, from, to }) => ({
      file,
      before: text.slice(Math.max(0, from - 70), from).replace(/\s+/g, " "),
      text: text.slice(from, to).replace(/\s+/g, " ").trim(),
    })),
  };
}
