/**
 * Times `plan` of `schematic` on large structures, from the request to the result, in both native
 * bridges, and checks that the results are the same.
 *
 *     bun parity/schematic-speed.ts BLOOD_BRIDGE TYPESCRIPT_BRIDGE [--rounds=9]
 *
 * No game takes part. Rounds alternate between the bridges, and times are medians.
 */
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { randomFrom } from "./build-geometry.js";
import { option } from "./harness.js";

const ROUNDS = option("rounds", 9);
const paths = process.argv.slice(2).filter((a) => !a.startsWith("--"));
assert(paths.length === 2, "Name the Blood and the TypeScript executable");
const TOKEN = "speed-token";

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((done) => probe.listen(0, "127.0.0.1", done));
  const { port } = probe.address() as { port: number };
  await new Promise((done) => probe.close(done));
  return port;
}

async function start(path: string) {
  const [pack, mcp] = [await freePort(), await freePort()];
  const server = Bun.spawn(
    [resolve(path), `--port=${pack}`, `--mcp-port=${mcp}`],
    {
      env: { ...process.env, MCP_BRIDGE_TOKEN: TOKEN },
      stdout: "ignore",
      stderr: "ignore",
    }
  );
  const base = `http://127.0.0.1:${pack}`;
  for (let i = 0; ; i++) {
    const up = await fetch(`${base}/api/status`).then(
      (r) => r.ok,
      () => false
    );
    if (up) break;
    assert(i < 200, `${path} did not start`);
    await Bun.sleep(25);
  }
  await fetch(`${base}/api/hello`, {
    method: "POST",
    body: JSON.stringify({ packVersion: "1", worldName: "Speed", players: [] }),
  });
  // A pack that stays silent counts as gone.
  const polls = setInterval(() => void fetch(`${base}/api/poll`), 2000);
  const plan = async (args: string) => {
    const body = `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"schematic","arguments":${args},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"speed","version":"1"},"io.modelcontextprotocol/clientCapabilities":{}}}}`;
    const started = performance.now();
    const response = await fetch(`http://127.0.0.1:${mcp}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${TOKEN}`,
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/call",
        "Mcp-Name": "schematic",
      },
      body,
    });
    const text = await response.text();
    const ms = performance.now() - started;
    const line = text.trimStart().startsWith("{")
      ? text
      : text
          .split("\n")
          .find((l) => l.startsWith("data:") && l.length > 6)!
          .slice(5);
    assert(line.includes(`"result"`), `${path}: ${text.slice(0, 500)}`);
    const { result } = JSON.parse(line) as {
      result: { structuredContent?: { success: boolean; data: Plan } };
    };
    assert(result.structuredContent?.success, text.slice(0, 500));
    return { ms, data: result.structuredContent.data };
  };
  const stop = () => {
    clearInterval(polls);
    server.kill();
  };
  return { plan, stop };
}
interface Plan {
  uniqueCells: number;
  fillOps: number;
}

const random = randomFrom(5);
const whole = (n: number) => Math.floor(random() * n);
const NAMES = ["stone", "dirt", "glass", "oak_planks", "gold_block"];
function runs(cells: number, longest: number): number[][] {
  const out: number[][] = [];
  for (let left = cells; left > 0;) {
    const count = Math.min(left, 1 + whole(longest));
    out.push([count, whole(4)]);
    left -= count;
  }
  return out;
}
const side = 125;
const cube = side ** 3;
const boxes = (count: number, spread: number, reach: number) => ({
  regions: Array.from({ length: count }, () => {
    const [x, y, z] = [whole(spread), whole(100), whole(spread)];
    const far = (n: number) => n + whole(reach);
    return {
      x,
      y,
      z,
      x2: far(x!),
      y2: far(y!),
      z2: far(z!),
      block: NAMES[whole(5)],
    };
  }),
});
const voxels = (list: number[][], edge = side) => ({
  palette: NAMES,
  size: [edge, edge, edge],
  voxels: list,
});
const INPUTS: [string, object][] = [
  // A request may have 4 MiB.
  [
    "658,503 blocks, all apart",
    voxels(
      Array.from({ length: 87 ** 3 }, (_, i) => [
        1,
        ((i % 87) + (Math.floor(i / 87) % 87) + Math.floor(i / 7569)) % 3,
      ]),
      87
    ),
  ],
  ["1.95 M blocks, 0.6 M runs", voxels(runs(cube, 6))],
  ["1.95 M blocks, 39,000 runs", voxels(runs(cube, 100))],
  ["1.95 M blocks, 1 run", voxels([[cube, 0]])],
  ["8,000 boxes that overlap", boxes(8000, 100, 8)],
  ["8,000 boxes far apart", boxes(8000, 4000, 8)],
  ["200 boxes", boxes(200, 60, 12)],
];

const median = (values: number[]) =>
  values.toSorted((a, b) => a - b)[values.length >> 1]!;
const bridges = [await start(paths[0]!), await start(paths[1]!)];
console.log("milliseconds from request to result, TypeScript -> Blood");
try {
  for (const [name, input] of INPUTS) {
    const args = JSON.stringify({ action: "plan", ...input });
    const times: number[][] = [[], []];
    let fills = 0;
    // The first round warms up.
    for (let i = 0; i <= ROUNDS; i++) {
      const [blood, ts] = [
        await bridges[0]!.plan(args),
        await bridges[1]!.plan(args),
      ];
      assert.deepEqual(blood.data, ts.data, name);
      fills = ts.data.fillOps;
      if (i) [blood, ts].forEach(({ ms }, k) => times[k]!.push(ms));
      // Large requests need fewer rounds.
      if (i >= 3 && times[1]!.reduce((a, b) => a + b) > 7000) break;
    }
    const [blood, ts] = times.map(median) as [number, number];
    console.log(
      `${name.padEnd(28)} ${(args.length / 1e6).toFixed(1).padStart(5)} MB ${String(fills).padStart(8)} fills ${ts.toFixed(1).padStart(8)} -> ${blood.toFixed(1).padStart(6)} (${(ts / blood).toFixed(0)}x)`
    );
  }
} finally {
  for (const bridge of bridges) bridge.stop();
}
process.exit(0);
