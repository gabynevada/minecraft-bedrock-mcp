/**
 * Times whole requests in native bridges, from the request to its result, with a fake game: how long
 * they take, how much processor time the bridge needs for them, its start and its memory.
 *
 *     bun parity/request-speed.ts BLOOD_BRIDGE TYPESCRIPT_BRIDGE [MORE...] [--rounds=7] [--scale=1] [--only=TEXT]
 *
 * Rounds alternate between the bridges, and times are medians over the rounds. The processor time
 * is the steadier number, because the fake game takes no part in it.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { Block } from "./scan-bridges.js";
import { option } from "./harness.js";
import { onFreePorts, startNative } from "./ports.js";
import { newWorld, Pack, rpc, type Side } from "./two-bridges.js";

const ROUNDS = option("rounds", 7);
const SCALE = option("scale", 1);
const paths = process.argv.slice(2).filter((a) => !a.startsWith("--"));
assert(paths.length, "Name the executables to time");
const TOKEN = "speed-token";

/** Processor time that a process has used, in milliseconds, and its memory in megabytes. */
function usage(pid: number): { cpu: number; memory: number } {
  const { stdout } = Bun.spawnSync([
    "ps",
    "-o",
    process.platform === "linux" ? "cputimes=,rss=" : "time=,rss=",
    "-p",
    String(pid),
  ]);
  const [time, rss] = stdout.toString().trim().split(/\s+/) as [string, string];
  let seconds = time.split(":").reduce((all, part) => all * 60 + +part, 0);
  if (process.platform === "linux") {
    // The standard clock of Linux has 100 ticks a second.
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    seconds = (Number(fields[11]) + Number(fields[12])) / 100;
  }
  return { cpu: seconds * 1000, memory: Number(rss) / 1024 };
}

const NAMES = ["stone", "dirt", "grass_block", "oak_planks", "glass", "sand"];
/** Hills with houses, the same for every bridge. */
function block(x: number, y: number, z: number): Block {
  const ground = 64 + Math.floor(4 * Math.sin(x / 9) + 3 * Math.cos(z / 7));
  const name =
    y > ground
      ? "air"
      : NAMES[(x * 7 + y * 3 + z * 5) % (y > ground - 2 ? 6 : 2)]!;
  return { block: `minecraft:${name}`, states: {} };
}

async function start(path: string) {
  const env = { ...process.env, MCP_BRIDGE_TOKEN: TOKEN };
  const {
    server,
    ports: [pack, mcp],
  } = await onFreePorts(2, async (ports) => ({
    ...(await startNative(resolve(path), ports, env)),
    ports,
  }));
  const world = newWorld({});
  world.getBlockDirect = block;
  const packUrl = `http://127.0.0.1:${pack}`;
  const side: Side = {
    name: "Blood",
    url: `http://127.0.0.1:${mcp}/mcp`,
    packUrl,
    token: TOKEN,
    pack: new Pack(packUrl, world, {}),
  };
  await side.pack.settle();
  return { path, side, server };
}

const tool = (name: string, args: object) =>
  [
    "tools/call",
    `"name":"${name}","arguments":${JSON.stringify(args)},`,
  ] as const;
const BOX = { min: { x: 0, y: 58, z: 0 }, max: { x: 31, y: 73, z: 31 } };
/** What to send, how often in a round, and how many at once. */
const WORK: [string, readonly [string, string], number, number][] = [
  ["server/discover", ["server/discover", ""], 400, 1],
  ["tools/list", ["tools/list", ""], 100, 1],
  ["Time of day", tool("world", { action: "get_time" }), 200, 1],
  ["The same, 16 at once", tool("world", { action: "get_time" }), 800, 16],
  ["Players", tool("player", { action: "list_all_players" }), 200, 1],
  [
    "Scan of 32x16x32, text",
    tool("scan", {
      action: "inspect",
      bounds: BOX,
      render: { format: "text" },
    }),
    10,
    1,
  ],
  [
    "The same with a picture",
    tool("scan", { action: "inspect", bounds: BOX }),
    10,
    1,
  ],
];

const median = (values: number[]) =>
  values.toSorted((a, b) => a - b)[values.length >> 1]!;

// How long a start takes, one after another.
const starts = paths.map((): number[] => []);
for (let i = 0; i < ROUNDS; i++)
  for (const [k, path] of paths.entries()) {
    const env = { ...process.env, MCP_BRIDGE_TOKEN: TOKEN };
    await onFreePorts(2, async (ports) => {
      const began = performance.now();
      const server = Bun.spawn(
        [resolve(path), `--port=${ports[0]}`, `--mcp-port=${ports[1]}`],
        { env, stdin: "ignore", stdout: "ignore", stderr: "ignore" }
      );
      try {
        while (performance.now() - began < 5000)
          if (
            await fetch(`http://127.0.0.1:${ports[1]}/healthz`).then(
              () => true,
              () => false
            )
          )
            break;
          else await Bun.sleep(1);
        starts[k]!.push(performance.now() - began);
      } finally {
        server.kill();
        await server.exited;
      }
    });
  }

const bridges = [];
for (const path of paths) bridges.push(await start(path));
const row = (name: string, cells: string[]) =>
  console.log(name.padEnd(24) + cells.map((c) => c.padStart(22)).join(""));
row(
  "",
  paths.map((path) => basename(path))
);
row(
  "Start, ms",
  starts.map((all) => median(all).toFixed(1))
);
row(
  "Memory at rest, MB",
  bridges.map(({ server }) => usage(server.pid).memory.toFixed(1))
);
const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7);
for (const [name, [method, params], times, atOnce] of WORK) {
  if (only && !name.includes(only)) continue;
  const wall = bridges.map((): number[] => []);
  const cpu = bridges.map((): number[] => []);
  const count = Math.max(atOnce, Math.round(times * SCALE));
  // The first round warms up.
  for (let round = 0; round <= ROUNDS; round++)
    for (const [k, { side, server }] of bridges.entries()) {
      const before = usage(server.pid).cpu;
      const took: number[] = [];
      let left = count;
      await Promise.all(
        Array.from({ length: atOnce }, async () => {
          while (left-- > 0) {
            const began = performance.now();
            const result = (await rpc(side, method, params)) as {
              isError?: boolean;
            };
            took.push(performance.now() - began);
            assert(!result.isError, `${name}: ${JSON.stringify(result)}`);
          }
        })
      );
      if (!round) continue;
      wall[k]!.push(median(took));
      cpu[k]!.push((usage(server.pid).cpu - before) / count);
    }
  row(
    name,
    bridges.map(
      (_, k) =>
        `${median(wall[k]!).toFixed(2)} ms, ${(cpu[k]!.reduce((a, b) => a + b) / cpu[k]!.length).toFixed(3)} cpu`
    )
  );
}
row(
  "Memory at the end, MB",
  bridges.map(({ server }) => usage(server.pid).memory.toFixed(1))
);
for (const { side, server } of bridges) {
  await side.pack.stop();
  server.kill();
}
process.exit(0);
