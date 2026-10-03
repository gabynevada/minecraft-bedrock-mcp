/**
 * Switches a staged copy of the flat test template to normal terrain, keeping
 * its fixed seed and Beta APIs experiment. Used by `TERRAIN=1 bds.sh up` for
 * tests that need real biomes (the flat world is all plains).
 *
 *   bun terrain.ts <level.dat>
 */
import nbt from "prismarine-nbt";

const GENERATOR_INFINITE = 1;

const path = process.argv[2];
if (!path) throw new Error("usage: bun terrain.ts <level.dat>");

const file = Buffer.from(await Bun.file(path).arrayBuffer());
// Bedrock level.dat: int32 storage version, int32 payload length, then
// little-endian NBT.
const { parsed } = await nbt.parse(file.subarray(8), "little");
const generator = parsed.value["Generator"];
if (generator?.type !== "int") throw new Error("level.dat has no Generator");
generator.value = GENERATOR_INFINITE;

const body = nbt.writeUncompressed(parsed, "little");
const header = Buffer.alloc(8);
header.writeInt32LE(file.readInt32LE(0), 0);
header.writeInt32LE(body.length, 4);
await Bun.write(path, Buffer.concat([header, body]));
console.log(`terrain: ${path} now generates normal terrain`);
