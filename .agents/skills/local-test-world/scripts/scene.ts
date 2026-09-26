// Rebuild the standard scene without resetting the world. A final block map
// makes overlapping construction steps deterministic; typed schematic writes
// also succeed when the requested blocks are already present.
import { McpTestClient } from "../../../../tests/helpers/mcp-client.ts";

type States = Record<string, string | number | boolean>;
interface SceneBlock {
  x: number;
  y: number;
  z: number;
  block: string;
  states: States;
}

const client = new McpTestClient(
  process.env["MCP_URL"] ?? "http://localhost:8060",
  process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token"
);
const G = -61;
const OWNER_TAG = "mcp_local_test_scene";
const blocks = new Map<string, SceneBlock>();

function set(
  x: number,
  y: number,
  z: number,
  block: string,
  states: States = {}
): void {
  blocks.set(`${x},${y},${z}`, { x, y, z, block, states });
}
function fill(
  x: number,
  y: number,
  z: number,
  x2: number,
  y2: number,
  z2: number,
  block: string,
  states: States = {}
): void {
  for (let bx = Math.min(x, x2); bx <= Math.max(x, x2); bx++)
    for (let by = Math.min(y, y2); by <= Math.max(y, y2); by++)
      for (let bz = Math.min(z, z2); bz <= Math.max(z, z2); bz++)
        set(bx, by, bz, block, states);
}

// Pond with a sand rim: two deep, three in its middle.
fill(13, G, 1, 20, G - 1, 8, "sand");
fill(14, G, 2, 19, G - 1, 7, "water");
fill(16, G - 2, 4, 17, G - 2, 5, "water");
// Hill: stone core with grass caps.
fill(-8, G + 1, 10, -1, G + 2, 17, "stone");
fill(-7, G + 3, 11, -2, G + 4, 16, "stone");
fill(-6, G + 5, 12, -3, G + 5, 15, "grass_block");
fill(-8, G + 2, 10, -1, G + 2, 17, "grass_block");
// Tree.
fill(8, G + 5, 12, 12, G + 7, 16, "oak_leaves");
fill(10, G + 1, 14, 10, G + 6, 14, "oak_log");
// House floor, walls and corners. The interior air is explicit.
fill(0, G, 0, 8, G, 6, "cobblestone");
fill(0, G + 1, 0, 8, G + 4, 6, "oak_planks");
fill(1, G + 1, 1, 7, G + 4, 5, "air");
for (const x of [0, 8])
  for (const z of [0, 6]) fill(x, G + 1, z, x, G + 4, z, "oak_log");
for (const x of [2, 6])
  for (const z of [0, 6]) fill(x, G + 2, z, x, G + 3, z, "glass_pane");
for (const x of [0, 8]) fill(x, G + 2, 3, x, G + 3, 3, "glass_pane");
// Script API writes place individual permutations, so include both halves.
set(4, G + 1, 6, "wooden_door", { direction: 3, upper_block_bit: false });
set(4, G + 2, 6, "wooden_door", { direction: 3, upper_block_bit: true });
// Gable roof and slab ridge.
for (let i = 0; i <= 3; i++) {
  const y = G + 5 + i;
  fill(-1, y, i - 1, 9, y, i - 1, "dark_oak_stairs", { weirdo_direction: 2 });
  fill(-1, y, 7 - i, 9, y, 7 - i, "dark_oak_stairs", { weirdo_direction: 3 });
  if (i < 3) {
    fill(0, y, i, 0, y, 6 - i, "oak_planks");
    fill(8, y, i, 8, y, 6 - i, "oak_planks");
  }
}
fill(-1, G + 8, 3, 9, G + 8, 3, "dark_oak_slab");
// Furnishings and yard.
set(2, G + 1, 1, "crafting_table");
set(6, G + 1, 1, "chest");
fill(1, G + 1, 4, 7, G + 1, 4, "red_carpet");
set(1, G + 3, 1, "lantern");
set(-2, G + 1, 8, "poppy");
set(11, G + 1, 9, "dandelion");

const mobs = [
  { type: "cow", name: "mcp_scene_cow_1", x: -4, z: 3 },
  { type: "cow", name: "mcp_scene_cow_2", x: -5, z: 5 },
  { type: "sheep", name: "mcp_scene_sheep", x: 12, z: -4 },
  { type: "villager", name: "mcp_scene_villager", x: 4, z: 3 },
];

async function checked(
  tool: string,
  args: Record<string, unknown>
): Promise<void> {
  const result = await client.callTool(tool, args);
  if (result.isError) throw new Error(`${tool}: ${result.text}`);
}

try {
  await client.initialize();
  // Removal can fail on the first run because the area is absent. A checked
  // add immediately afterwards establishes the desired single named area;
  // a real removal failure (leaving a duplicate) makes that add fail too.
  await client.callTool("execute_command", {
    command: "tickingarea remove scene",
  });
  await checked("execute_command", {
    command: "tickingarea add -10 -64 -10 30 -40 26 scene",
  });
  // Only our tagged mobs are despawned. Unrelated entities, including legacy
  // untagged scene mobs whose ownership is unknowable, remain untouched.
  await checked("entities", { op: "remove", tags: [OWNER_TAG] });
  await checked("schematic", {
    regions: [...blocks.values()],
    air_mode: "place",
  });
  for (const mob of mobs) {
    // The reserved name also recovers an interrupted run between summon/tag.
    // Do not summon again if an untagged named mob already exists.
    const selector = `@e[type=${mob.type},name=${mob.name}]`;
    const presence = await client.callTool("execute_command", {
      command: `testfor ${selector}`,
    });
    if (presence.isError) {
      // testfor reports no match as a command failure. Tagging afterwards is
      // checked, so an unavailable bridge or bad selector cannot pass silently.
      await checked("execute_command", {
        command: `summon ${mob.type} ${mob.name} ${mob.x} ${G + 1} ${mob.z}`,
      });
    }
    await checked("execute_command", {
      command: `tag ${selector} add ${OWNER_TAG}`,
    });
  }
  console.log(
    `scene: ${blocks.size} blocks, ${mobs.length} owned mobs, 0 failed`
  );
} catch (error) {
  console.error(
    `scene failed: ${error instanceof Error ? error.message : String(error)}`
  );
  process.exitCode = 1;
} finally {
  await client.close();
}
