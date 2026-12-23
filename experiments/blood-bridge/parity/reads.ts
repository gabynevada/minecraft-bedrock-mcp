/** Read latency and basic correctness on a real server. See real.sh. */
import assert from "node:assert/strict";
import { MinecraftClient } from "../../../src/client/minecraft-client.js";

const [url, token] = process.argv.slice(2);
assert(url && token);
const client = new MinecraftClient({ url, token });
await client.connect();
async function call(name: string, args: Record<string, unknown>) {
  const result = await client.sdk.callTool({ name, arguments: args });
  return result.structuredContent as {
    success: boolean;
    message: string;
    data: Record<string, unknown>;
  };
}
const command = (text: string) => call("execute_command", { command: text });
const read = (x: number, y: number, z: number) =>
  call("block_query", { op: "get", x, y, z });

await command("tickingarea add 0 -64 0 15 -50 15 parity true");
await Bun.sleep(1500);
for (const block of ["gold_block", "oak_stairs", "glass"]) {
  assert((await command(`setblock 3 -58 3 minecraft:${block}`)).success, block);
  const got = await read(3, -58, 3);
  assert.equal(got.data["block"], `minecraft:${block}`);
}
assert.equal((await read(90000, 0, 90000)).data["loaded"], false);
assert.equal((await command("not_a_command")).success, false);

async function sample(count: number, work: () => Promise<unknown>) {
  const times: number[] = [];
  for (let i = 0; i < count; i++) {
    const start = performance.now();
    await work();
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  const at = (q: number) => times[Math.floor(q * (count - 1))]!.toFixed(0);
  return `median ${at(0.5)} ms, p95 ${at(0.95)} ms`;
}
console.log("one read at a time:", await sample(80, () => read(3, -58, 3)));
console.log(
  "eight reads at once:",
  await sample(30, () =>
    Promise.all(Array.from({ length: 8 }, (_, i) => read(i, -58, 3)))
  )
);
console.log(
  "one command at a time:",
  await sample(30, () => command("testfor @a"))
);
// The sessionless protocol leaves nothing to close.
process.exit(0);
