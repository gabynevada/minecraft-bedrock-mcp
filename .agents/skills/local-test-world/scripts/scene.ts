// Build the standard test scene on the flat template world: a furnished
// house with a gable roof, a pond, a hill, a tree and a few mobs. Every BDS
// restart re-imports a clean world, so run this again after `bds.sh pack`
// or `bds.sh reset`. The layout is documented in ../SKILL.md.
import { McpTestClient } from "../../../../tests/helpers/mcp-client.ts";

const client = new McpTestClient(
  process.env["MCP_URL"] ?? "http://localhost:8060",
  process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token"
);
await client.initialize();

const G = -61; // top of the flat world's grass layer
const cmds: string[] = [
  // No player is online, so keep the scene's chunks loaded.
  `tickingarea add -10 -64 -10 30 -40 26 scene`,
  // Pond with a sand rim: 2 deep, 3 deep in the middle (down to bedrock)
  `fill 13 ${G} 1 20 ${G - 1} 8 sand`,
  `fill 14 ${G} 2 19 ${G - 1} 7 water`,
  `fill 16 ${G - 2} 4 17 ${G - 2} 5 water`,
  // Hill: stone core, grass cap
  `fill -8 ${G + 1} 10 -1 ${G + 2} 17 stone`,
  `fill -7 ${G + 3} 11 -2 ${G + 4} 16 stone`,
  `fill -6 ${G + 5} 12 -3 ${G + 5} 15 grass_block`,
  `fill -8 ${G + 2} 10 -1 ${G + 2} 17 grass_block replace stone`,
  // Tree
  `fill 8 ${G + 5} 12 12 ${G + 7} 16 oak_leaves`,
  `fill 10 ${G + 1} 14 10 ${G + 6} 14 oak_log`,
  // House: cobblestone floor, plank walls, log corners
  `fill 0 ${G} 0 8 ${G} 6 cobblestone`,
  `fill 0 ${G + 1} 0 8 ${G + 4} 6 oak_planks hollow`,
  `fill 1 ${G + 1} 1 7 ${G + 4} 5 air`,
  `fill 0 ${G + 1} 0 0 ${G + 4} 0 oak_log`,
  `fill 8 ${G + 1} 0 8 ${G + 4} 0 oak_log`,
  `fill 0 ${G + 1} 6 0 ${G + 4} 6 oak_log`,
  `fill 8 ${G + 1} 6 8 ${G + 4} 6 oak_log`,
  // Windows: two each on the N and S walls, one each on E and W
  `fill 2 ${G + 2} 0 2 ${G + 3} 0 glass_pane`,
  `fill 6 ${G + 2} 0 6 ${G + 3} 0 glass_pane`,
  `fill 2 ${G + 2} 6 2 ${G + 3} 6 glass_pane`,
  `fill 6 ${G + 2} 6 6 ${G + 3} 6 glass_pane`,
  `fill 0 ${G + 2} 3 0 ${G + 3} 3 glass_pane`,
  `fill 8 ${G + 2} 3 8 ${G + 3} 3 glass_pane`,
  // Door in the south wall (placing the lower half adds the upper half)
  `setblock 4 ${G + 1} 6 wooden_door ["direction"=3]`,
];
// Gable roof: stairs rising from the N and S eaves to a slab ridge at z=3
for (let i = 0; i <= 3; i++) {
  const y = G + 5 + i;
  cmds.push(
    `fill -1 ${y} ${i - 1} 9 ${y} ${i - 1} dark_oak_stairs ["weirdo_direction"=2]`,
    `fill -1 ${y} ${7 - i} 9 ${y} ${7 - i} dark_oak_stairs ["weirdo_direction"=3]`
  );
  if (i < 3) {
    cmds.push(
      `fill 0 ${y} ${i} 0 ${y} ${6 - i} oak_planks`,
      `fill 8 ${y} ${i} 8 ${y} ${6 - i} oak_planks`
    );
  }
}
cmds.push(
  `fill -1 ${G + 8} 3 9 ${G + 8} 3 dark_oak_slab`,
  // Interior and yard
  `setblock 2 ${G + 1} 1 crafting_table`,
  `setblock 6 ${G + 1} 1 chest`,
  `fill 1 ${G + 1} 4 7 ${G + 1} 4 red_carpet`,
  `setblock 1 ${G + 3} 1 lantern`,
  `setblock -2 ${G + 1} 8 poppy`,
  `setblock 11 ${G + 1} 9 dandelion`,
  `summon cow -4 ${G + 1} 3`,
  `summon cow -5 ${G + 1} 5`,
  `summon sheep 12 ${G + 1} -4`,
  `summon villager 4 ${G + 1} 3`
);

let fails = 0;
for (const command of cmds) {
  const r = await client.callTool("execute_command", { command });
  if (r.isError) {
    fails++;
    console.log(`FAIL ${command} → ${r.text.slice(0, 160)}`);
  }
}
console.log(`scene: ${cmds.length} commands, ${fails} failed`);
process.exit(fails > 0 ? 1 : 0);
