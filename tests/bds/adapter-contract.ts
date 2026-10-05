/** Native command/result adapter checks using one fixture-owned simulated player. */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { McpTestClient } from "../helpers/mcp-client.js";

const client = new McpTestClient(
  process.env["MCP_URL"] ?? "http://localhost:8060",
  process.env["MCP_BRIDGE_TOKEN"] ?? "e2e-token"
);
const output = process.env["MC_SHOTS"] ?? "/tmp/mcp-adapter-contract";
mkdirSync(output, { recursive: true });
const name = `Adapter_${Date.now().toString(36)}`;
const area = `adapter_${Date.now().toString(36)}`;
let index = 0;
let created = false;
let loaded = false;
const checks: Array<{
  name: string;
  status: "passed" | "skipped";
  reason?: string;
}> = [];

function object(value: unknown): Record<string, unknown> {
  assert(value && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}
async function call(
  tool: string,
  args: Record<string, unknown>,
  error = false
) {
  const result = await client.callTool(tool, args);
  writeFileSync(
    join(output, `${++index}-${tool}.json`),
    JSON.stringify({ args, result }, null, 2)
  );
  assert.equal(result.isError, error, `${tool}: ${result.text}`);
  return result;
}
function data(
  result: Awaited<ReturnType<typeof call>>
): Record<string, unknown> {
  return object(object(result.raw.result?.["structuredContent"])["data"]);
}
function pass(name: string) {
  checks.push({ name, status: "passed" });
  console.log(`PASS ${name}`);
}
const command = (command: string) => call("execute_command", { command });
const player = (
  action: string,
  args: Record<string, unknown> = {},
  error = false
) => call("player", { action, player_name: name, ...args }, error);

await client.connect();
try {
  await command(`tickingarea add 20 -64 16 31 -40 26 ${area} true`);
  loaded = true;
  await Bun.sleep(500);
  const actor = data(
    await call("agent", {
      action: "create",
      name,
      spawn: { x: 24, y: -60, z: 20 },
    })
  );
  created = true;
  assert.equal(actor["player_name"], name);
  // Native creation and the bridge's playerSpawn event travel independently.
  // Wait for the read-only player directory before testing name-based adapters.
  const directoryDeadline = Date.now() + 5000;
  while (true) {
    const directory = data(
      await call("player", { action: "list_all_players" })
    );
    const players = directory["result"] as Array<{ name: string }>;
    if (players.some((entry) => entry.name === name)) break;
    assert(
      Date.now() < directoryDeadline,
      "Created native player never appeared in bridge directory"
    );
    await Bun.sleep(100);
  }

  await player("set_gamemode", { gamemode: "creative" });
  await command(`testfor @a[name=${JSON.stringify(name)},m=creative]`);
  pass(
    "quoted exact player gamemode command succeeds and native readback matches"
  );

  await player("give_item", { item_id: "minecraft:diamond", amount: 1 });
  const inventory = data(await player("get_inventory"))["result"] as Array<{
    typeId: string;
    amount: number;
  }>;
  const diamondCount = (items: typeof inventory) =>
    items
      .filter((item) => item.typeId === "minecraft:diamond")
      .reduce((total, item) => total + item.amount, 0);
  assert.equal(diamondCount(inventory), 1);
  pass(
    "quoted exact player give command succeeds and inventory contains the item"
  );

  const location = object(data(await player("get_location"))["result"]);
  assert(
    [location["x"], location["y"], location["z"]].every(
      (value) => typeof value === "number" && Number.isFinite(value)
    )
  );
  assert(Math.abs(Number(location["x"]) - 24) < 2);
  assert(Math.abs(Number(location["z"]) - 20) < 2);
  assert.notDeepEqual(
    [location["x"], location["y"], location["z"]],
    [0, 64, 0]
  );
  pass("native location query returns the fixture player position");

  const rejected = await player(
    "give_item",
    { item_id: "minecraft:adapter_fixture_missing_item", amount: 1 },
    true
  );
  assert.equal(
    object(rejected.raw.result?.["structuredContent"])["success"],
    false
  );
  assert.equal(
    diamondCount(
      data(await player("get_inventory"))["result"] as typeof inventory
    ),
    1
  );
  pass("native invalid item failure propagates through the player tool");

  const abilities = await player("get_abilities", {}, true);
  assert.match(abilities.text, /ABILITY_READ_UNSUPPORTED/);
  pass("unsupported native ability reads return an honest error");

  // agentNameSchema deliberately excludes spaces, so this fixture cannot create
  // such a player. Unit tests verify serialization for names with spaces/quotes.
  checks.push({
    name: "native player name containing spaces",
    status: "skipped",
    reason:
      "Managed agent names require /^[A-Za-z0-9_-]{1,32}$/; use a network-player fixture to test a space-containing native name.",
  });
  console.log(
    "SKIP native player name containing spaces: managed-agent schema excludes spaces; quoted-name serialization is unit-tested"
  );
} finally {
  try {
    if (created) await call("agent", { action: "remove", agent: name });
  } finally {
    try {
      if (loaded) await command(`tickingarea remove ${area}`);
    } finally {
      writeFileSync(
        join(output, "adapter-checks.json"),
        JSON.stringify(checks, null, 2)
      );
      await client.close();
    }
  }
}
