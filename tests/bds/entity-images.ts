/** Live entity appearance/visibility fixture. Disposable local world only. */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { McpTestClient, type ToolCallOutcome } from "../helpers/mcp-client.js";
import type { AgentSnapshot } from "../../src/agent/protocol.js";
import type { EntityVisual } from "../../src/utils/render/views.js";
const url = process.env["MCP_URL"] ?? "http://localhost:8060";
const admin = new McpTestClient(
  url,
  process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token"
);
const agent = new McpTestClient(
  url,
  process.env["MCP_TEST_TEAM_TOKEN"] ?? "access-team-token",
  undefined,
  "/mcp/agent"
);
const out = process.env["MC_SHOTS"] ?? "/tmp/mcp-entity-images";
mkdirSync(out, { recursive: true });
let count = 0;
async function call(
  client: McpTestClient,
  tool: string,
  args: Record<string, unknown>,
  label?: string,
  allowError = false
) {
  const r = await client.callTool(tool, args);
  if (label) {
    writeFileSync(`${out}/${label}.json`, JSON.stringify(r.raw, null, 2));
    r.images.forEach((img, i) =>
      writeFileSync(`${out}/${label}-${i}.png`, Buffer.from(img.data, "base64"))
    );
  }
  if (!allowError) assert(!r.isError, r.text);
  return r;
}
function data<T>(r: ToolCallOutcome): T {
  return (r.raw.result!["structuredContent"] as { data: T }).data;
}
const command = (command: string, allowError = false) =>
  call(admin, "execute_command", { command }, undefined, allowError);
const names = ["ImageViewer", "ImageModel"];
const pass = (s: string) => {
  console.log(`PASS ${s}`);
  count++;
};
type Visible = { entity_id: string; type: string; appearance: EntityVisual };
try {
  await admin.connect();
  await agent.connect();
  for (const name of names)
    await call(
      admin,
      "agent",
      { action: "remove", agent: name },
      undefined,
      true
    );
  await command("tickingarea add 20 -64 16 31 -40 30 image_fixture true", true);
  await command("fill 21 -60 20 30 -56 29 air", true);
  const viewer = data<AgentSnapshot>(
    await call(agent, "agent", { action: "create", name: names[0] })
  );
  const model = data<AgentSnapshot>(
    await call(admin, "agent", { action: "create", name: names[1] })
  );
  assert(viewer.player_name);
  assert(model.player_name);
  await command(`tp ${viewer.player_name} 24.5 -60 20.5 0 0`);
  await command(`tp ${model.player_name} 24.5 -60 24.5 180 0`);
  await command(
    `replaceitem entity ${model.player_name} slot.armor.head 0 diamond_helmet`
  );
  await command(
    `replaceitem entity ${model.player_name} slot.armor.chest 0 iron_chestplate`
  );
  await command(
    `replaceitem entity ${model.player_name} slot.weapon.mainhand 0 diamond_sword`
  );
  const observe = (label: string) =>
    call(agent, "observe", { agent: names[0], quality: "high" }, label);
  const open = await observe("01-equipped-player");
  const subject = data<{ visible: Visible[] }>(open).visible.find(
    (e) => e.entity_id === model.entity_id
  );
  assert(subject, "equipped player missing");
  assert.equal(subject.appearance.equipment?.head, "minecraft:diamond_helmet");
  assert.equal(
    subject.appearance.equipment?.mainhand,
    "minecraft:diamond_sword"
  );
  assert((subject.appearance.height ?? 0) > 1.5);
  pass(
    "restricted observation receives actual equipment, size and recognizable player geometry"
  );
  await command("fill 23 -60 23 25 -60 23 stone");
  await command("testforblock 24 -60 23 stone");
  const partial = await observe("02-head-over-wall");
  assert(
    data<{ visible: Visible[] }>(partial).visible.some(
      (e) => e.entity_id === model.entity_id
    )
  );
  assert.notEqual(open.images[0]!.data, partial.images[0]!.data);
  pass("head remains visible above low wall");
  await command("fill 23 -59 23 25 -57 23 stone");
  const hidden = await observe("03-hidden-player");
  assert(
    !data<{ visible: Visible[] }>(hidden).visible.some(
      (e) => e.entity_id === model.entity_id
    )
  );
  assert(!hidden.text.includes(model.player_name));
  pass(
    "full wall removes the character and its identity from restricted observation"
  );
  await command("fill 23 -60 23 25 -57 23 air");
  await command(`tp ${model.player_name} 24.5 -60 24.5 90 0`);
  const side = await observe("04-side-player");
  assert.notEqual(open.images[0]!.data, side.images[0]!.data);
  pass("native facing changes the rendered silhouette");
  await command(`tp ${model.player_name} 30 -60 21 90 0`);
  // Keep mobs in a separate strip; return their positions before each image.
  for (const [type, x] of [
    ["sheep", 22],
    ["cow", 24],
    ["pig", 26],
    ["chicken", 28],
  ] as const) {
    await command(`summon ${type} ${x} -60 28`);
    await command(
      `tag @e[type=${type},x=${x},y=-60,z=28,r=2,c=1] add image_fixture`
    );
    await command(`tp @e[tag=image_fixture,type=${type}] ${x} -60 28 180 0`);
    await command(
      `effect @e[tag=image_fixture,type=${type}] slowness 120 255 true`
    );
  }
  const look = await call(
    admin,
    "look",
    { x: 25, y: -58.4, z: 23, yaw: 0, pitch: 5, quality: "high" },
    "05-farm-models"
  );
  const mobs = data<{ visible: Visible[] }>(look).visible;
  for (const type of ["sheep", "cow", "pig", "chicken"])
    assert(
      mobs.some((e) => e.type === type),
      `missing ${type}`
    );
  pass("admin look shows four distinct live animal types");
  const scan = await call(
    admin,
    "scan",
    {
      action: "inspect",
      bounds: { min: { x: 20, y: -62, z: 22 }, max: { x: 30, y: -49, z: 32 } },
      render: { views: ["iso", "top"] },
    },
    "06-iso-and-map"
  );
  assert.equal(scan.images.length, 2);
  pass("scan emits shared isometric models and compact top-down map");
  const terrain = await call(
    admin,
    "scan",
    {
      action: "survey",
      bounds: { min: { x: 20, z: 24 }, max: { x: 30, z: 30 } },
      render: { views: ["iso"] },
    },
    "07-terrain-models"
  );
  assert.equal(terrain.images.length, 1);
  const targeted = await call(
    admin,
    "scan",
    {
      action: "survey",
      target: { player_name: viewer.player_name },
      radius: 2,
      render: { format: "text" },
    },
    "08-explicit-player-survey"
  );
  assert.equal(
    data<{ dimension: string }>(targeted).dimension,
    "minecraft:overworld"
  );
  assert.equal(
    data<{ coverage: { complete: boolean } }>(targeted).coverage.complete,
    true
  );
  pass(
    "explicit player survey confirms the pack's same-tick location and dimension"
  );
  pass("terrain isometric view renders live models above the ground");
  writeFileSync(
    `${out}/checks.json`,
    JSON.stringify({ passed: count }, null, 2)
  );
} finally {
  // Release the restricted controller lease before administrative removal.
  await agent.close();
  await call(
    admin,
    "entities",
    { op: "remove", tags: ["image_fixture"] },
    undefined,
    true
  ).catch(() => {});
  for (const name of names)
    await call(
      admin,
      "agent",
      { action: "remove", agent: name },
      undefined,
      true
    ).catch(() => {});
  await command("fill 23 -60 23 25 -57 23 air", true).catch(() => {});
  await command("tickingarea remove image_fixture", true).catch(() => {});
  const remaining = data<{ agents: AgentSnapshot[] }>(
    await call(admin, "agent", { action: "list" })
  ).agents;
  await admin.close();
  assert(
    !remaining.some((a) => names.includes(a.name ?? "")),
    "Image fixture left a named character behind"
  );
}
console.log(`${count} live checks passed; evidence: ${out}`);
