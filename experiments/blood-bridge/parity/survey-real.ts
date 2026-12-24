/** Surveys, site checks, snapshots and resources on real Minecraft: the same calls from each bridge,
 * and how long they take. Run it through real.sh:
 *
 *   parity/real.sh parity/survey-real.ts blood=B ts=T
 *
 * The first bridge builds a small landscape and records its results. Every later one must give the
 * same text, pictures and resources. */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MinecraftClient } from "../../../src/client/minecraft-client.js";
import { difference } from "./delivery.js";
import { decodePng } from "./harness.js";

const [url, token, name] = process.argv.slice(2);
const shared = process.env["PARITY_DIR"];
assert(url && token && name && shared, "Run this through real.sh");
const record = join(shared, "survey-real.json");
const client = new MinecraftClient({ url, token });
await client.connect();

type Json = Record<string, unknown>;
interface Content {
  type: string;
  text?: string;
  data?: string;
}
async function call(tool: string, args: Json) {
  const result = await client.sdk.callTool({ name: tool, arguments: args });
  const content = result.content as Content[];
  return {
    text: content[0]!.text!,
    envelope: result.structuredContent as Json,
    images: content.filter((c) => c.type === "image").map((c) => c.data!),
  };
}
const command = async (text: string) => {
  const { envelope } = await call("execute_command", { command: text });
  return envelope;
};
async function resource(uri: string): Promise<string> {
  const { contents } = await client.sdk.readResource({ uri });
  const [part] = contents as Array<{ text?: string; blob?: string }>;
  return part!.text ?? part!.blob!;
}

// --- The landscape -----------------------------------------------------------

// The world is flat, with grass at y = -61.
const build = [
  "tickingarea add 0 -64 0 95 -33 63 parity true",
  "gamerule domobspawning false",
  "gamerule dodaylightcycle false",
  "gamerule randomtickspeed 0",
];
const things = [
  // A hill, a pond with a sandy bottom, a wood, a path and a stone house with a wooden roof.
  "fill 2 -60 2 14 -60 14 dirt",
  "fill 4 -59 4 12 -59 12 grass_block",
  "fill 6 -58 6 10 -58 10 stone",
  "fill 20 -63 4 28 -61 12 sand",
  "fill 21 -62 5 27 -61 11 water",
  "fill 36 -60 6 36 -56 6 oak_log",
  "fill 34 -56 4 38 -54 8 oak_leaves",
  "fill 42 -60 10 42 -56 10 birch_log",
  "fill 40 -56 8 44 -55 12 birch_leaves",
  "fill 0 -61 30 63 -61 31 grass_path",
  "fill 40 -60 36 50 -56 46 stone_bricks hollow",
  "fill 39 -55 35 51 -55 47 oak_planks",
  "setblock 45 -59 36 glass",
  "setblock 45 -60 36 air",
  "fill 10 -60 40 13 -60 43 cactus",
  "fill 10 -60 50 20 -60 50 oak_fence",
  "fill 25 -61 50 29 -61 54 lava",
  "setblock 56 -60 56 sea_lantern",
  "fill 58 -60 40 58 -50 40 cobblestone_wall",
];
const first = !existsSync(record);
if (first) {
  for (const text of build) await command(text);
  await Bun.sleep(2000);
  for (const text of things) {
    const result = await command(text);
    if (result["success"] !== true)
      console.log(`${text}: ${result["message"] as string}`);
  }
  await command("summon armor_stand Parity 30 -59 30");
  // Water and lava come to rest.
  await Bun.sleep(8000);
}

// --- Comparison --------------------------------------------------------------

const box2 = (x: number, z: number, x2: number, z2: number) => ({
  min: { x, z },
  max: { x: x2, z: z2 },
});
const box3 = (a: number[], b: number[]) => ({
  min: { x: a[0], y: a[1], z: a[2] },
  max: { x: b[0], y: b[1], z: b[2] },
});
const text = { render: { format: "text" } };

const results: Record<string, string> = {};
const snapshots: string[] = [];
/** Takes out of a text what differs between any two runs. */
const settled = (value: string) =>
  value
    .replaceAll(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "TIME")
    .replaceAll(
      /"(startedAt|completedAt|expires_at|expiresAt|timestamp)":\d+/g,
      '"$1":0'
    )
    .replaceAll(
      /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?:-\d+)?/g,
      "HANDLE"
    );

async function keep(what: string, tool: string, args: Json): Promise<Json> {
  const { text: said, envelope, images } = await call(tool, args);
  assert(envelope["success"], `${what}: ${said}`);
  let exact = said;
  const delivery = envelope["delivery"] as Json | undefined;
  if (delivery) {
    // The rest of a large result is a resource.
    exact = "";
    const index = JSON.parse(await resource(delivery["uri"] as string)) as Json;
    for (let next = index["first"] as string | null; next;) {
      const page = JSON.parse(await resource(next)) as {
        chunk: string;
        next: string | null;
      };
      exact += page.chunk;
      next = page.next;
    }
    assert.equal(exact.length, index["characters"]);
  }
  const { data } = JSON.parse(exact) as { data: Json };
  if (data["snapshot_id"]) snapshots.push(data["snapshot_id"] as string);
  const pictures = images.map((image) => {
    const { width, height, pixels } = decodePng(Buffer.from(image, "base64"));
    return `${width}x${height} ${Bun.hash(pixels)}`;
  });
  results[what] = settled([said, exact, ...pictures].join("\n"));
  return data;
}
const scan = (what: string, args: Json) => keep(what, "scan", args);
const survey = (what: string, bounds: Json, more: Json = {}) =>
  scan(what, { action: "survey", bounds, ...more });

const footprint = { width: 7, depth: 6, height: 5 };
const whole = box2(0, 0, 63, 63);
const all = await survey("the whole land", whole, { footprint, ...text });
const wholeId = snapshots.at(-1)!;
const again = (more: Json) => ({
  action: "inspect",
  snapshot_id: wholeId,
  ...more,
});
assert((all["candidates"] as Json[]).some((c) => c["kind"] === "construction"));
assert((all["candidates"] as Json[]).some((c) => c["kind"] === "vegetation"));
const sites = all["sites"] as Array<{ bounds: Json }>;
assert.equal(sites.length, 5);
await scan(
  "the land as pictures",
  again({ render: { views: ["top", "iso", "iso_nw", "iso_sw"] } })
);
for (const candidate of ["candidate-1", "candidate-2", "candidate-3"]) {
  await scan(
    `${candidate}, plans`,
    again({ candidate_id: candidate, render: { format: "plans" } })
  );
  await scan(
    `${candidate}, picture`,
    again({ candidate_id: candidate, render: { views: ["iso", "south"] } })
  );
}
await survey("the pond", box2(17, 1, 31, 15), text);
await survey("next to the house", whole, {
  footprint,
  reference: box3([39, -60, 35], [51, -55, 47]),
  side: "west",
  setback: 3,
});
await scan("around a place", {
  action: "survey",
  target: { x: 45, z: 41 },
  radius: 9,
});
for (const [i, { bounds }] of sites.entries())
  await scan(`site ${i}`, { action: "validate_site", bounds, clearance: i });
await scan("a site in the house", {
  action: "validate_site",
  bounds: box3([44, -60, 40], [54, -57, 50]),
});
await scan("a site above the pond", {
  action: "validate_site",
  bounds: box3([22, -60, 6], [25, -58, 9]),
  exclude: [box3([30, -60, 0], [31, -50, 60])],
  setback: 5,
});
await scan("the house as plans", {
  action: "inspect",
  bounds: box3([38, -61, 34], [52, -54, 48]),
  render: { format: "plans" },
});
await scan("large plans", {
  action: "inspect",
  bounds: box3([0, -64, 0], [63, -57, 63]),
  render: { format: "plans" },
});
// All 4,096 cells are solid, and the result lists the place of each.
await keep("every block", "block_query", {
  op: "read",
  bounds: box3([0, -64, 0], [31, -61, 31]),
});
assert(
  results["every block"]!.includes('"delivery"'),
  "large results are kept"
);
// More places than the world has ticking areas: a leaked one would show.
for (let i = 0; i < 11; i++) {
  const x = 3000 + i * 400;
  const far = await survey(`far land ${i}`, box2(x, 90, x + 39, 129), text);
  assert((far["coverage"] as Json)["complete"], "far land was not loaded");
}
await scan("a far site", {
  action: "validate_site",
  bounds: box3([9000, -60, 0], [9009, -55, 9]),
});

for (const uri of [
  "minecraft://blocks/stone",
  "minecraft://blocks/minecraft:oak_stairs",
  "minecraft://block-catalog/_/0",
  "minecraft://block-catalog/stairs/0",
  "minecraft://block-catalog/_/64",
])
  results[uri] = await resource(uri);
const { data: ran } = (await command("say parity")) as { data: Json };
results["a receipt"] = settled(
  (await resource(`minecraft://operations/${ran["id"] as string}`)).replace(
    /"createdAt":\d+/,
    ""
  )
).replace(/"executionMs":[\d.]+/, "");

if (first) {
  writeFileSync(record, JSON.stringify({ name, results }));
  console.log(`${Object.keys(results).length} results recorded`);
} else {
  const recorded = JSON.parse(readFileSync(record, "utf8")) as {
    name: string;
    results: Record<string, string>;
  };
  let wrong = 0;
  for (const what of new Set([
    ...Object.keys(results),
    ...Object.keys(recorded.results),
  ])) {
    if (results[what] === recorded.results[what]) continue;
    wrong++;
    console.log(
      `MISMATCH ${what}${difference(results[what], recorded.results[what])} (TypeScript stands for ${name} here, Blood for ${recorded.name})`
    );
  }
  console.log(
    `${Object.keys(results).length} results compared with ${recorded.name}, ${wrong} mismatches`
  );
  if (wrong) process.exitCode = 1;
}

// --- Time --------------------------------------------------------------------

async function time(what: string, count: number, args: Json): Promise<void> {
  const times: number[] = [];
  for (let i = 0; i < count; i++) {
    const start = performance.now();
    const { envelope } = await call("scan", args);
    times.push(performance.now() - start);
    assert(envelope["success"]);
  }
  times.sort((a, b) => a - b);
  const at = (q: number) => times[Math.floor(q * (count - 1))]!.toFixed(0);
  console.log(
    `${what}: median ${at(0.5)} ms, fastest ${at(0)} ms, slowest ${at(1)} ms (${count} calls)`
  );
}
await time("survey of 64x64 as text", 8, {
  action: "survey",
  bounds: whole,
  footprint,
  ...text,
});
await time("survey of 64x64 as a map", 8, {
  action: "survey",
  bounds: whole,
  footprint,
});
await time("survey of 64x64, 4 views", 5, {
  action: "survey",
  bounds: whole,
  render: { views: ["top", "iso", "iso_nw", "iso_sw"] },
});
await time("site of 20x20x20", 8, {
  action: "validate_site",
  bounds: box3([0, -60, 0], [19, -41, 19]),
});
await survey("a fresh snapshot", whole);
const fresh = snapshots.at(-1)!;
await time("that land again, 3D", 20, {
  action: "inspect",
  snapshot_id: fresh,
  render: { views: ["iso"] },
});
await time("that land again, text", 20, {
  action: "inspect",
  snapshot_id: fresh,
  ...text,
});
process.exit();
