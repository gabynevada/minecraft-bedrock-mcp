/**
 * Runs every comparison of the two bridges that needs no Minecraft: what CI runs, and what a change to
 * either bridge has to pass.
 *
 *     blood build -o bridge && bun parity/all.ts [path/to/bridge] [--part=1/3] [--only=tools,goals]
 *
 * One script runs after another, because many at once make each other late and fail for that alone.
 * `--part` runs a share of them, so that machines can divide the work. A script that fails shows the
 * end of what it said. Exits 1 if one failed. Nothing here contacts the real decision service.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { bridgeExecutable } from "./harness.js";

/** Each script and about how many seconds it takes, to divide them evenly. */
const SCRIPTS: Record<string, number> = {
  "embodied-service": 100,
  scan: 75,
  goals: 75,
  controller: 70,
  "embodied-command": 60,
  stopping: 50,
  views: 40,
  transport: 40,
  build: 35,
  survey: 30,
  schematic: 30,
  wiki: 30,
  tools: 25,
  policies: 25,
  agents: 25,
  sequence: 20,
  "player-mode": 20,
  "player-binding": 20,
  foundation: 15,
  "first-person": 15,
  jobs: 12,
  resources: 12,
  embodied: 12,
  "command-line": 6,
};
/** These build what they need themselves, and take no bridge. */
const SELF_CONTAINED = new Set([
  "embodied",
  "embodied-service",
  "first-person",
  "foundation",
  "goals",
  "player-binding",
  "policies",
  "stopping",
  "views",
]);

const option = (name: string) =>
  process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const bridge = bridgeExecutable(
  process.argv.slice(2).find((a) => !a.startsWith("--"))
);
for (const name of Object.keys(SCRIPTS))
  assert(existsSync(join(import.meta.dir, `${name}.ts`)), `no ${name}.ts`);

let names = Object.keys(SCRIPTS);
const only = option("only")?.split(",");
if (only) {
  const unknown = only.filter((name) => !names.includes(name));
  assert(!unknown.length, `unknown: ${unknown.join(", ")}`);
  names = only;
}
const part = option("part");
if (part) {
  const [n, of] = part.split("/").map(Number);
  assert(n && of && n <= of, "--part=1/3, for example");
  // The longest first, each to the share that has least to do.
  const shares = Array.from({ length: of }, () => ({
    seconds: 0,
    names: [] as string[],
  }));
  for (const name of names.toSorted((a, b) => SCRIPTS[b]! - SCRIPTS[a]!)) {
    const least = shares.reduce((a, b) => (b.seconds < a.seconds ? b : a));
    least.seconds += SCRIPTS[name]!;
    least.names.push(name);
  }
  names = shares[n - 1]!.names;
}

const failed: string[] = [];
for (const name of names) {
  const begun = performance.now();
  const child = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, `${name}.ts`),
      ...(SELF_CONTAINED.has(name) ? [] : [bridge]),
    ],
    {
      cwd: join(import.meta.dir, ".."),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 1_200_000,
    }
  );
  const said = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const status = await child.exited;
  const seconds = ((performance.now() - begun) / 1000).toFixed(0);
  console.log(`${status ? "FAILED" : "ok    "} ${name} (${seconds} s)`);
  // Not a failure, but it should not become a habit. See `runParts`.
  for (const [line] of said.join("\n").matchAll(/^AGAIN: .*/gm))
    console.log(`       ${line}`);
  if (!status) continue;
  failed.push(name);
  // The TypeScript bridge logs every connection.
  const text = said
    .join("\n")
    .replace(
      /^(?:Behavior pack|Pack disconnected|Player |PackBridge |MCP ).*\n/gm,
      ""
    );
  const at = text.indexOf("MISMATCH");
  if (at >= 0) console.log(text.slice(at, at + 4000));
  console.log(`...\n${text.slice(-3000)}`);
}
console.log(
  failed.length
    ? `${failed.length} of ${names.length} failed: ${failed.join(", ")}`
    : `all ${names.length} passed`
);
process.exit(failed.length ? 1 : 0);
