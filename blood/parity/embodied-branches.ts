/**
 * Finds the parts of the embodied agent in TypeScript that the cases of `embodied.ts` never reach.
 * `embodied.ts --part=branches` bundles this file and runs it in Node:
 *
 *     node embodied-branches.js <file with requests, one JSON list a line>
 */
import { readFileSync } from "node:fs";
import { measure } from "./coverage.js";
import { original } from "./embodied-originals.js";

const asks = readFileSync(process.argv[2]!);
const found = await measure(async () => {
  // Together the requests are longer than a string may be.
  for (let from = 0; from < asks.length;) {
    const to = asks.indexOf("\n", from);
    const [op, args] = JSON.parse(asks.toString("utf8", from, to)) as [
      string,
      string[],
    ];
    from = to + 1;
    await original(op, args);
  }
});
console.log(JSON.stringify(found));
